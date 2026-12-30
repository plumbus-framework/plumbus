import type { ChatEvent } from '@plumbus/chat';

export type ChatUiStatus = 'idle' | 'streaming' | 'awaiting_confirmation' | 'cooldown' | 'error';

export type ChatUiMessage = {
  role: 'user' | 'assistant';
  content: string;
  sources?: string[];
  inScope?: boolean;
  refusalReason?: 'off_topic' | 'unsafe' | 'asking_for_action' | 'pii_request' | null;
  /** App-defined client actions the reply carries (chats declaring `clientActions`). The page carries them out. */
  clientActions?: unknown[];
  /** Set when the server replaced the streamed text (`message.replaced`): the replacement's code. */
  replacedCode?: string;
};

export type ChatUiNotice = {
  code: string;
  message: string;
  retryAfterSeconds?: number;
};

export type ChatUiPendingConfirmation = {
  actionId: string;
  capabilityName: string;
  confirmationMessage: string;
  expiresAt: string;
  /** Echo this back to `chatConfirmAction` so the server can detect schema
   * drift between propose and confirm. May be missing when talking to a
   * pre-0.1.4 server — apps that wire confirmation should treat that as a
   * configuration error. */
  schemaHash?: string;
  /** Path B: echoed back to `POST /chat/:name/confirm` as `inputSchemaHash`.
   * Required to confirm a tool-calling action; absence is a config error. */
  inputSchemaHash?: string;
  /** Path B: validated, redacted projection for rendering the confirmation. */
  projection?: unknown;
};

export type ChatUiConfirmResult = {
  actionId: string;
  decision: 'confirm' | 'reject';
  pendingStatus: 'confirmed' | 'rejected' | 'failed' | 'indeterminate' | 'expired';
  executionStatus: 'not_requested' | 'succeeded' | 'failed' | 'indeterminate';
};

export interface ChatUiState {
  messages: ChatUiMessage[];
  status: ChatUiStatus;
  notices: ChatUiNotice[];
  pendingConfirmation: ChatUiPendingConfirmation | null;
  lastConfirmResult: ChatUiConfirmResult | null;
}

/**
 * Split message state used internally by `useChat` so committed history keeps
 * a stable array reference across streaming token updates while the in-flight
 * assistant message lives in `streamingMessage`.
 */
export interface ChatStreamState {
  committedMessages: ChatUiMessage[];
  streamingMessage: ChatUiMessage | null;
  status: ChatUiStatus;
  notices: ChatUiNotice[];
  pendingConfirmation: ChatUiPendingConfirmation | null;
  lastConfirmResult: ChatUiConfirmResult | null;
}

export const MAX_CHAT_NOTICES = 50;

function appendNotice(notices: ChatUiNotice[], notice: ChatUiNotice): ChatUiNotice[] {
  const next = [...notices, notice];
  return next.length > MAX_CHAT_NOTICES ? next.slice(next.length - MAX_CHAT_NOTICES) : next;
}

export const initialChatUiState: ChatUiState = {
  messages: [],
  status: 'idle',
  notices: [],
  pendingConfirmation: null,
  lastConfirmResult: null,
};

export const initialChatStreamState: ChatStreamState = {
  committedMessages: [],
  streamingMessage: null,
  status: 'idle',
  notices: [],
  pendingConfirmation: null,
  lastConfirmResult: null,
};

/** What a finished turn adds to its assistant message. */
export function completedTurnFields(
  evt: Extract<ChatEvent, { type: 'turn.completed' }>,
): Pick<ChatUiMessage, 'inScope' | 'refusalReason' | 'clientActions'> {
  return {
    inScope: evt.inScope,
    refusalReason: evt.refusalReason ?? null,
    ...(evt.clientActions ? { clientActions: evt.clientActions } : {}),
  };
}

/**
 * Pure event-to-state reducer. Used by `useChat` to fold the SSE event stream
 * into UI state. Pulled out of the hook so the state-transition logic is
 * testable without rendering React.
 */
export function applyChatEvent(state: ChatUiState, evt: ChatEvent): ChatUiState {
  switch (evt.type) {
    case 'turn.started':
      return { ...state, status: 'streaming' };

    case 'message.delta': {
      const messages = [...state.messages];
      const last = messages[messages.length - 1];
      if (last?.role === 'assistant') {
        messages[messages.length - 1] = { ...last, content: last.content + evt.text };
      } else {
        messages.push({ role: 'assistant', content: evt.text });
      }
      return { ...state, messages };
    }

    case 'message.replaced': {
      // The server withdrew the streamed draft: the bubble shows the replacement only.
      const messages = [...state.messages];
      const last = messages[messages.length - 1];
      if (last?.role === 'assistant') {
        messages[messages.length - 1] = { ...last, content: evt.text, replacedCode: evt.code };
      } else {
        messages.push({ role: 'assistant', content: evt.text, replacedCode: evt.code });
      }
      return { ...state, messages };
    }

    case 'source.added': {
      // Attach cited source ids to the assistant message currently being
      // streamed. We dedupe; the model may name the same source repeatedly.
      const messages = [...state.messages];
      const last = messages[messages.length - 1];
      if (last?.role === 'assistant') {
        const sources = new Set([...(last.sources ?? []), evt.source.id]);
        messages[messages.length - 1] = { ...last, sources: [...sources] };
      }
      return { ...state, messages };
    }

    case 'notice':
      return {
        ...state,
        notices: appendNotice(state.notices, {
          code: evt.code,
          message: evt.message,
          retryAfterSeconds: evt.retryAfterSeconds,
        }),
        status: evt.code === 'chat.cooldown_active' ? 'cooldown' : state.status,
      };

    case 'confirmation_required':
      return {
        ...state,
        status: 'awaiting_confirmation',
        pendingConfirmation: {
          actionId: evt.actionId,
          capabilityName: evt.capabilityName,
          confirmationMessage: evt.confirmationMessage,
          expiresAt: evt.expiresAt,
          schemaHash: evt.schemaHash,
          inputSchemaHash: evt.inputSchemaHash,
          projection: evt.projection,
        },
      };

    // tool.* events surface as notices only — never as chat message bubbles.
    case 'tool.started':
      return state;

    case 'tool.completed':
      return {
        ...state,
        notices: appendNotice(state.notices, {
          code: 'chat.tool_completed',
          message: `Tool ${evt.name} completed`,
        }),
      };

    case 'tool.failed':
      return {
        ...state,
        notices: appendNotice(state.notices, { code: evt.code, message: evt.message }),
      };

    case 'confirmation.resolved': {
      const hasDifferentPending =
        state.pendingConfirmation !== null && state.pendingConfirmation.actionId !== evt.actionId;
      return {
        ...state,
        pendingConfirmation: hasDifferentPending ? state.pendingConfirmation : null,
        status: hasDifferentPending ? state.status : 'idle',
        lastConfirmResult: {
          actionId: evt.actionId,
          decision: evt.decision,
          pendingStatus: evt.pendingStatus,
          executionStatus: evt.executionStatus,
        },
      };
    }

    case 'turn.completed': {
      const messages = [...state.messages];
      const lastIdx = messages.length - 1;
      const last = messages[lastIdx];
      if (last?.role === 'assistant') {
        messages[lastIdx] = {
          ...last,
          ...completedTurnFields(evt),
        };
      }
      return { ...state, messages, status: 'idle' };
    }

    case 'turn.failed':
      return { ...state, status: 'error' };

    default:
      return state;
  }
}

/**
 * Single-pass batch reducer equivalent to folding `applyChatEvent` over
 * `events`. Coalesces consecutive `message.delta` tokens into one string
 * concatenation and clones `state.messages` / `state.notices` at most once per
 * batch.
 */
export function applyChatEvents(state: ChatUiState, events: readonly ChatEvent[]): ChatUiState {
  if (events.length === 0) return state;

  let messages = state.messages;
  let messagesCloned = false;
  let notices = state.notices;
  let noticesCloned = false;
  let status = state.status;
  let pendingConfirmation = state.pendingConfirmation;
  let lastConfirmResult = state.lastConfirmResult;
  let pendingDeltaText = '';
  let hasDelta = false;
  let changed = false;

  const ensureMessagesCloned = () => {
    if (!messagesCloned) {
      messages = state.messages.slice();
      messagesCloned = true;
    }
  };

  const pushNotice = (notice: ChatUiNotice) => {
    if (!noticesCloned) {
      notices = state.notices.slice();
      noticesCloned = true;
    }
    notices.push(notice);
    changed = true;
  };

  const flushDelta = () => {
    if (!hasDelta) return;
    ensureMessagesCloned();
    const lastIdx = messages.length - 1;
    const last = messages[lastIdx];
    if (last?.role === 'assistant') {
      messages[lastIdx] = { ...last, content: last.content + pendingDeltaText };
    } else {
      messages.push({ role: 'assistant', content: pendingDeltaText });
    }
    pendingDeltaText = '';
    hasDelta = false;
    changed = true;
  };

  for (let i = 0; i < events.length; i++) {
    const evt = events[i];
    if (!evt) continue;

    switch (evt.type) {
      case 'turn.started':
        if (status !== 'streaming') {
          status = 'streaming';
          changed = true;
        }
        break;

      case 'message.delta':
        pendingDeltaText += evt.text;
        hasDelta = true;
        break;

      case 'message.replaced': {
        // The server withdrew the streamed draft, unflushed deltas included.
        pendingDeltaText = '';
        hasDelta = false;
        ensureMessagesCloned();
        const lastIdx = messages.length - 1;
        const last = messages[lastIdx];
        const replaced = { content: evt.text, replacedCode: evt.code };
        if (last?.role === 'assistant') {
          messages[lastIdx] = { ...last, ...replaced };
        } else {
          messages.push({ role: 'assistant', ...replaced });
        }
        changed = true;
        break;
      }

      case 'source.added': {
        flushDelta();
        const lastIdx = messages.length - 1;
        const last = messages[lastIdx];
        if (last?.role === 'assistant') {
          if (!last.sources?.includes(evt.source.id)) {
            ensureMessagesCloned();
            messages[lastIdx] = {
              ...last,
              sources: last.sources ? [...last.sources, evt.source.id] : [evt.source.id],
            };
            changed = true;
          }
        }
        break;
      }

      case 'notice':
        pushNotice({
          code: evt.code,
          message: evt.message,
          retryAfterSeconds: evt.retryAfterSeconds,
        });
        if (evt.code === 'chat.cooldown_active') {
          status = 'cooldown';
        }
        break;

      case 'confirmation_required':
        status = 'awaiting_confirmation';
        pendingConfirmation = {
          actionId: evt.actionId,
          capabilityName: evt.capabilityName,
          confirmationMessage: evt.confirmationMessage,
          expiresAt: evt.expiresAt,
          schemaHash: evt.schemaHash,
          inputSchemaHash: evt.inputSchemaHash,
          projection: evt.projection,
        };
        changed = true;
        break;

      case 'tool.started':
        break;

      case 'tool.completed':
        pushNotice({
          code: 'chat.tool_completed',
          message: `Tool ${evt.name} completed`,
        });
        break;

      case 'tool.failed':
        pushNotice({ code: evt.code, message: evt.message });
        break;

      case 'confirmation.resolved':
        if (pendingConfirmation === null || pendingConfirmation.actionId === evt.actionId) {
          pendingConfirmation = null;
          status = 'idle';
        }
        lastConfirmResult = {
          actionId: evt.actionId,
          decision: evt.decision,
          pendingStatus: evt.pendingStatus,
          executionStatus: evt.executionStatus,
        };
        changed = true;
        break;

      case 'turn.completed': {
        flushDelta();
        const lastIdx = messages.length - 1;
        const last = messages[lastIdx];
        if (last?.role === 'assistant') {
          ensureMessagesCloned();
          messages[lastIdx] = {
            ...last,
            ...completedTurnFields(evt),
          };
        }
        status = 'idle';
        changed = true;
        break;
      }

      case 'turn.failed':
        status = 'error';
        changed = true;
        break;

      default:
        break;
    }
  }

  flushDelta();

  if (!changed) return state;

  if (noticesCloned && notices.length > MAX_CHAT_NOTICES) {
    notices = notices.slice(notices.length - MAX_CHAT_NOTICES);
  }

  return {
    messages,
    status,
    notices,
    pendingConfirmation,
    lastConfirmResult,
  };
}

/**
 * Single-pass batch reducer for the split `ChatStreamState` used by `useChat`.
 * Keeps `committedMessages` referentially stable across streaming deltas and
 * source updates, only allocating a new `committedMessages` array when a turn
 * starts or commits.
 */
export function applyChatEventsToStreamState(
  state: ChatStreamState,
  events: readonly ChatEvent[],
  replyStartIndex = 0,
): ChatStreamState {
  if (events.length === 0) return state;

  let committedMessages = state.committedMessages;
  let committedCloned = false;
  let streamingMessage = state.streamingMessage;
  let notices = state.notices;
  let noticesCloned = false;
  let status = state.status;
  let pendingConfirmation = state.pendingConfirmation;
  let lastConfirmResult = state.lastConfirmResult;
  let pendingDeltaText = '';
  let hasDelta = false;
  let changed = false;

  // A confirmation reply can follow a proposal without an intervening user message.
  const lastReplyMessage = () =>
    committedMessages.length > replyStartIndex ? committedMessages.at(-1) : undefined;

  const ensureCommittedCloned = () => {
    if (!committedCloned) {
      committedMessages = state.committedMessages.slice();
      committedCloned = true;
    }
  };

  const pushNotice = (notice: ChatUiNotice) => {
    if (!noticesCloned) {
      notices = state.notices.slice();
      noticesCloned = true;
    }
    notices.push(notice);
    changed = true;
  };

  const flushDelta = () => {
    if (!hasDelta) return;
    if (streamingMessage) {
      streamingMessage = {
        ...streamingMessage,
        content: streamingMessage.content + pendingDeltaText,
      };
    } else {
      const last = lastReplyMessage();
      if (last?.role === 'assistant') {
        ensureCommittedCloned();
        committedMessages.pop();
        streamingMessage = { ...last, content: last.content + pendingDeltaText };
      } else {
        streamingMessage = { role: 'assistant', content: pendingDeltaText };
      }
    }
    pendingDeltaText = '';
    hasDelta = false;
    changed = true;
  };

  for (let i = 0; i < events.length; i++) {
    const evt = events[i];
    if (!evt) continue;

    switch (evt.type) {
      case 'turn.started':
        if (status !== 'streaming') {
          status = 'streaming';
          changed = true;
        }
        break;

      case 'message.delta':
        pendingDeltaText += evt.text;
        hasDelta = true;
        break;

      case 'message.replaced': {
        // The server withdrew the streamed draft, unflushed deltas included.
        pendingDeltaText = '';
        hasDelta = false;
        const replaced = { content: evt.text, replacedCode: evt.code };
        const last = lastReplyMessage();
        if (!streamingMessage && last?.role === 'assistant') {
          ensureCommittedCloned();
          committedMessages[committedMessages.length - 1] = { ...last, ...replaced };
        } else {
          streamingMessage = { ...(streamingMessage ?? { role: 'assistant' }), ...replaced };
        }
        changed = true;
        break;
      }

      case 'source.added': {
        flushDelta();
        if (streamingMessage) {
          if (!streamingMessage.sources?.includes(evt.source.id)) {
            streamingMessage = {
              ...streamingMessage,
              sources: streamingMessage.sources
                ? [...streamingMessage.sources, evt.source.id]
                : [evt.source.id],
            };
            changed = true;
          }
        } else {
          const lastIdx = committedMessages.length - 1;
          const last = lastReplyMessage();
          if (last?.role === 'assistant' && !last.sources?.includes(evt.source.id)) {
            ensureCommittedCloned();
            committedMessages[lastIdx] = {
              ...last,
              sources: last.sources ? [...last.sources, evt.source.id] : [evt.source.id],
            };
            changed = true;
          }
        }
        break;
      }

      case 'notice':
        pushNotice({
          code: evt.code,
          message: evt.message,
          retryAfterSeconds: evt.retryAfterSeconds,
        });
        if (evt.code === 'chat.cooldown_active') {
          status = 'cooldown';
        }
        break;

      case 'confirmation_required':
        status = 'awaiting_confirmation';
        pendingConfirmation = {
          actionId: evt.actionId,
          capabilityName: evt.capabilityName,
          confirmationMessage: evt.confirmationMessage,
          expiresAt: evt.expiresAt,
          schemaHash: evt.schemaHash,
          inputSchemaHash: evt.inputSchemaHash,
          projection: evt.projection,
        };
        changed = true;
        break;

      case 'tool.started':
        break;

      case 'tool.completed':
        pushNotice({
          code: 'chat.tool_completed',
          message: `Tool ${evt.name} completed`,
        });
        break;

      case 'tool.failed':
        pushNotice({ code: evt.code, message: evt.message });
        break;

      case 'confirmation.resolved':
        if (pendingConfirmation === null || pendingConfirmation.actionId === evt.actionId) {
          flushDelta();
          if (streamingMessage) {
            ensureCommittedCloned();
            committedMessages.push(streamingMessage);
            streamingMessage = null;
          }
          pendingConfirmation = null;
          status = 'idle';
        }
        lastConfirmResult = {
          actionId: evt.actionId,
          decision: evt.decision,
          pendingStatus: evt.pendingStatus,
          executionStatus: evt.executionStatus,
        };
        changed = true;
        break;

      case 'turn.completed': {
        flushDelta();
        if (streamingMessage) {
          ensureCommittedCloned();
          committedMessages.push({
            ...streamingMessage,
            ...completedTurnFields(evt),
          });
          streamingMessage = null;
        } else {
          const lastIdx = committedMessages.length - 1;
          const last = lastReplyMessage();
          if (last?.role === 'assistant') {
            ensureCommittedCloned();
            committedMessages[lastIdx] = {
              ...last,
              ...completedTurnFields(evt),
            };
          }
        }
        status = 'idle';
        changed = true;
        break;
      }

      case 'turn.failed':
        flushDelta();
        if (streamingMessage) {
          ensureCommittedCloned();
          committedMessages.push(streamingMessage);
          streamingMessage = null;
        }
        status = 'error';
        changed = true;
        break;

      default:
        break;
    }
  }

  flushDelta();

  if (!changed) return state;

  if (noticesCloned && notices.length > MAX_CHAT_NOTICES) {
    notices = notices.slice(notices.length - MAX_CHAT_NOTICES);
  }

  return {
    committedMessages,
    streamingMessage,
    status,
    notices,
    pendingConfirmation,
    lastConfirmResult,
  };
}

/**
 * Appends a user message to local state. Used by `send()` before kicking off
 * the SSE request so the user sees their message immediately.
 */
export function pushUserMessage(state: ChatUiState, text: string): ChatUiState {
  return {
    ...state,
    messages: [...state.messages, { role: 'user', content: text }],
    status: 'streaming',
  };
}

/**
 * Commits any in-flight `streamingMessage` into `committedMessages` and appends
 * the new user message, transitioning status to `'streaming'`.
 */
export function pushUserMessageToStreamState(
  state: ChatStreamState,
  text: string,
): ChatStreamState {
  const userMessage: ChatUiMessage = { role: 'user', content: text };
  const committedMessages = state.streamingMessage
    ? [...state.committedMessages, state.streamingMessage, userMessage]
    : [...state.committedMessages, userMessage];
  return {
    ...state,
    committedMessages,
    streamingMessage: null,
    status: 'streaming',
  };
}

/**
 * Commits any in-flight `streamingMessage` into `committedMessages` without
 * losing partial streamed text (used on cancel, error, or interrupted stream).
 */
export function commitStreamingMessage(
  state: ChatStreamState,
  nextStatus?: ChatUiStatus,
): ChatStreamState {
  const status = nextStatus ?? state.status;
  if (!state.streamingMessage) {
    return status === state.status ? state : { ...state, status };
  }
  return {
    ...state,
    committedMessages: [...state.committedMessages, state.streamingMessage],
    streamingMessage: null,
    status,
  };
}

export interface BuildTurnBodyArgs {
  sessionId: string;
  userMessage: string;
  audience: string;
  locale: string;
  persistence?: 'server' | 'client';
  currentMessages: ChatUiMessage[];
}

export type WireRefusalReason = 'off_topic' | 'unsafe' | 'asking_for_action' | 'pii_request';

export interface WireHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Set on past assistant turns that were refusals. Used by the server's
   * behavioral cooldown guard when the chat runs with `saveToDb: false`
   * (cooldowns are enforced from clientHistory instead of from chat_session
   * state). Optional + nullable so legacy clients still parse. */
  refusalReason?: WireRefusalReason | null;
}

export interface TurnRequestBody {
  sessionId: string;
  userMessage: string;
  audience: string;
  locale: string;
  clientHistory?: WireHistoryMessage[];
}

/**
 * Builds the POST body for `/chat/:name/turn`.
 *
 * In `client` persistence mode the body carries the last 20 messages plus the
 * about-to-send user message as `clientHistory` — the server has no message
 * content of its own and uses this to give the model conversational context
 * (Decision 0009). Assistant messages also carry their `refusalReason` when
 * applicable so server-side behavioral cooldowns can run without DB state
 * (`defineChat({ persistence: { saveToDb: false } })`). In `server` mode
 * `clientHistory` is omitted; the server hydrates history from `ChatTurn` rows.
 *
 * The 20-message cap mirrors the server's `CLIENT_HISTORY_MAX_MESSAGES`. The
 * hook caps proactively so a long-lived conversation doesn't grow the request
 * past the server's reject threshold.
 */
export function buildTurnRequestBody(args: BuildTurnBodyArgs): TurnRequestBody {
  const body: TurnRequestBody = {
    sessionId: args.sessionId,
    userMessage: args.userMessage,
    audience: args.audience,
    locale: args.locale,
  };
  if (args.persistence === 'client') {
    const msgs = args.currentMessages;
    const len = msgs.length;
    const start = len > 19 ? len - 19 : 0;
    const wire: WireHistoryMessage[] = [];
    for (let i = start; i < len; i++) {
      const m = msgs[i];
      if (!m) continue;
      wire.push(
        m.role === 'assistant' && m.refusalReason
          ? { role: m.role, content: m.content, refusalReason: m.refusalReason }
          : { role: m.role, content: m.content },
      );
    }
    wire.push({ role: 'user', content: args.userMessage });
    body.clientHistory = wire;
  }
  return body;
}
