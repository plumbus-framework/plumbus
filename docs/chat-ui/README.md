# Chat UI (`@plumbus/chat-ui`)

React hooks and components that consume the `@plumbus/chat` turn protocol — SSE by default, JSON request/response when the chat is defined with `streaming: false`.

The package is intentionally thin: a state-managing hook, a high-level panel component, a small library of presentational sub-components, and pure helpers you can fold into your own UI.

## Two reading paths

- **Conceptual reference** (this file): wiring diagram, event vocabulary, persistence pairing matrix, action-confirmation rationale.
- **Agent recipes** at [`packages/chat-ui/instructions/`](../../packages/chat-ui/instructions/) (ships in the npm tarball at `node_modules/@plumbus/chat-ui/instructions/`):
  - [`instructions/framework.md`](../../packages/chat-ui/instructions/framework.md) — package boundary, exports, file map, critical rules
  - [`instructions/wiring-chat-panel.md`](../../packages/chat-ui/instructions/wiring-chat-panel.md) — default recipe with `<ChatPanel />`
  - [`instructions/custom-ui.md`](../../packages/chat-ui/instructions/custom-ui.md) — headless `useChat`, pure helpers, `readChatStream`
  - [`instructions/action-confirmation.md`](../../packages/chat-ui/instructions/action-confirmation.md) — the `confirm()` / `decline()` round-trip against `POST /chat/:name/confirm`

## Glossary

A few terms appear repeatedly. Pinning them down up front:

- **Turn** — one user message and everything the server emits in response (deltas, source attributions, optional confirmation, completion). One POST to `/chat/:name/turn` produces exactly one turn's worth of events.
- **Anchor** — a short, server-injected line in the system prompt that pins audience or locale for the model (e.g. `[Reply in 'en' only.]`, `[Audience: admin.]`). The hook never sees it; it's baked in before the model call.
- **Audience** — the caller's role bucket as the chat understands it (e.g. `'user'`, `'admin'`). Threaded all the way from `<ChatPanel audience=…>` through the request body to context-source filters and the prompt anchor.
- **Persistence mode** — server policy declared on the chat: whether message *prose* lives in the DB (`messageContent`) and whether the chat tables get written at all (`saveToDb`). Documented server-side in [defining-chats.md](../chat/defining-chats.md#persistence-mode-decision-0009); the UI side has to be told to match (see "Persistence pairing" below).

## How the pieces fit together

```
┌─ server (Node) ──────────────────────────────────────────────────────────┐
│                                                                          │
│   defineChat({ name, access, policy, context, persistence, … })          │
│             │                                                            │
│             ▼                                                            │
│   registerChatRoutes(app, routeConfig, [chat])                           │
│             │                                                            │
│             ▼                                                            │
│   POST /chat/:name/turn   (SSE by default; JSON if streaming: false)     │
└──────────────────────────┬───────────────────────────────────────────────┘
                           │  body: { sessionId, userMessage, audience,    │
                           │          locale, clientHistory? }             │
                           │  stream: ChatEvent[]                          │
┌──────────────────────────▼───────────────────────────────────────────────┐
│ browser                                                                  │
│                                                                          │
│   <ChatPanel chatName audience locale sessionId persistence? turnUrl? /> │
│             │                                                            │
│             ▼                                                            │
│   useChat({ … })                                                         │
│       fetch → readChatStream → applyChatEvent → React state              │
│                                                                          │
└──────────────────────────────────────────────────────────────────────────┘
```

The server owns chat definition and policy; the wire format is `ChatEvent[]`; the browser only renders state derived from those events. There is no second protocol — `<ChatPanel />` and a custom UI built on `readChatStream` consume the same stream.

## Prerequisites

- A Plumbus app with a server-side chat defined via `defineChat` and exposed over HTTP via `registerChatRoutes` (see [defining-chats.md](../chat/defining-chats.md)). The default turn URL is `POST /chat/:name/turn`.
- React 19. In Plumbus apps both React and React DOM come transitively through `@plumbus/ui`; do not add them to your own `package.json`.

## Install

`@plumbus/chat-ui` ships under the same major as `@plumbus/chat`:

```
pnpm add @plumbus/chat-ui
```

Peers: `@plumbus/chat` `0.3.x`, `@plumbus/core` `0.8.x`, `react` `>=19` (React DOM comes through `@plumbus/ui`; it is not a peer of `@plumbus/chat-ui`).

## Minimal usage

```tsx
'use client';
import { ChatPanel } from '@plumbus/chat-ui';
import { useState } from 'react';

export function HelpButton() {
  const [sessionId] = useState(() => crypto.randomUUID());
  return (
    <ChatPanel
      chatName="help"
      sessionId={sessionId}
      audience="user"
      locale="en"
    />
  );
}
```

By default the panel POSTs to `/chat/help/turn` with `credentials: 'include'` (cookie auth) and renders the streamed assistant reply incrementally.

## Surface map

| Symbol | Kind | Purpose |
|---|---|---|
| `ChatPanel` | component | Pre-wired panel: messages, notices, input, confirmation dialog. Use this when you don't need a custom layout. |
| `ChatMessages` | component | Just the message list. Accepts optional `streamingMessage` so committed messages render inside a memoized list separate from the live streaming bubble (true O(1) reconciliation per streaming frame, with the final bubble committing into the list on `turn.completed`). Renders cited sources via `SourceCitation`. |
| `ChatInput` | component | Just the textarea + send button, disables itself while a turn is in-flight. |
| `ConfirmationDialog` | component | Renders the model's `confirmationMessage` and exposes Confirm / Cancel callbacks. |
| `SourceCitation` | component | A single cited source pill. |
| `useChat` | hook | The state machine. Exposes `messages`, `committedMessages`, `streamingMessage`, `status`, `notices`, `pendingConfirmation`, `lastConfirmResult`, `send`, `confirm`, `decline`, `cancel`. |
| `useChatSession` | hook | **Placeholder** — returns local `useState` defaults. Stub kept on the barrel as a stable export point; `sessions` never populates. Do not depend on its shape. |
| `applyChatEvent` | helper | Pure reducer: `(state, ChatEvent) → state`. Use this to roll your own hook. |
| `applyChatEvents` | helper | Pure single-pass batch reducer: `(state, readonly ChatEvent[]) → state`. Coalesces consecutive `message.delta` tokens and clones arrays at most once per batch. |
| `buildTurnRequestBody` | helper | Pure: builds the POST body, including capped `clientHistory` for `persistence: 'client'`. |
| `pushUserMessage`, `initialChatUiState` | helpers | Building blocks for custom hooks. |
| `readChatStream` | helper | `(Response, options?) → AsyncIterable<ChatEvent>` incremental SSE parser. Scans arriving chunks for `\n\n` frame boundaries without rescanning buffered text, enforces `maxBufferChars` (default 1 MiB) before materializing frames, drops any unterminated trailing frame at EOF, and cancels/releases the reader on error or completion. Use directly if you're writing a non-React client. |
| `ChatUiState`, `ChatUiMessage`, `ChatUiNotice`, `ChatUiPendingConfirmation`, `ChatUiStatus`, `TurnRequestBody`, `BuildTurnBodyArgs` | types | The hook's shapes. |

## The `ChatEvent` vocabulary

A turn produces a sequence of `ChatEvent`s — the same `ChatEvent` union exported from `@plumbus/chat`. `useChat` folds them into state via `applyChatEvent`; a custom UI built on `readChatStream` consumes them directly.

| `type` | Carries | What it means |
|---|---|---|
| `turn.started` | `turnId`, `ordinal` | The server accepted the request and is about to call the model. Flip your UI into a "streaming" state. |
| `message.delta` | `text` | A chunk of assistant prose to append to the current assistant bubble. Multiple per turn. |
| `source.added` | `source: { id, origin, label? }` | A retrieved context source the model is using. Attach to the in-progress assistant message for citation rendering. |
| `notice` | `code`, `message`, `retryAfterSeconds?` | A non-fatal advisory: cooldown active, out of scope, provenance missing, etc. Render alongside the message stream; `chat.cooldown_active` flips the hook into `'cooldown'` status. |
| `confirmation_required` | `actionId`, `capabilityName`, `confirmationMessage`, `expiresAt`, `schemaHash?`, `inputSchemaHash?`, `projection?` | A turn paused awaiting user approval (Path A `action-guard`, or a Path B confirm-mode tool). Render the confirmation dialog; the hook's `confirm(actionId)` commits it via `POST /chat/:name/confirm`. `projection` (Path B) is a validated, ≤ 8 KiB preview — never a raw result. |
| `tool.started` | `toolCallId`, `name`, `kind` (`'capability'` \| `'flow'`) | A Path B tool call began executing. |
| `tool.completed` | `toolCallId`, `name`, `kind`, `projection?` | A tool call succeeded. `projection` is validated and ≤ 8 KiB — never a raw capability/flow result. |
| `tool.failed` | `toolCallId`, `name`, `kind`, `code`, `message` | A tool call failed with a safe error code. |
| `confirmation.resolved` | `actionId`, `decision` (`'confirm'` \| `'reject'`), `pendingStatus`, `executionStatus` | Terminal confirmation outcome. `pendingStatus` is one of `confirmed` \| `rejected` \| `failed` \| `indeterminate` \| `expired`. |
| `turn.completed` | `turnId`, `usage`, `cost`, `inScope?`, `refusalReason?`, `sources?` | Terminal success event. Hook flips status back to `'idle'`. |
| `turn.failed` | `code`, `message` | Terminal failure event (`chat.not_found`, budget exhaustion, `chat.resume_failed`, etc.). Hook flips to `'error'`. |

Exactly one of `turn.completed` or `turn.failed` (or `confirmation_required` followed by an out-of-band confirm) ends every turn. The hook's `status` field tracks the lifecycle so app code rarely needs to inspect events directly — but if you're writing a custom renderer, this is the full set.

## `<ChatPanel />`

| Prop | Type | Required | Notes |
|---|---|---|---|
| `chatName` | `string` | yes | Must match a chat registered with `registerChatRoutes`. |
| `sessionId` | `string` | yes | Caller generates (e.g. `crypto.randomUUID()`); persists across the conversation. For chats with `persistence.saveToDb: false`, this is the only handle the server has. |
| `audience` | `string` | yes | Threaded to the server's audience guard and prompt anchor. |
| `locale` | `string` | yes | BCP-47-ish. The server's locale guard validates against `policy.scope.locales` if set. |
| `persistence` | `'server' \| 'client'` | no (default `'server'`) | When `'client'`, the panel sends up to 20 prior messages per turn via `clientHistory` — must match the chat's `persistence.messageContent`. |
| `turnUrl` | `string` | no (default `/chat/{chatName}/turn`) | Override when your app namespaces routes under a prefix (e.g. `/api/chat/help/turn`). |
| `className` | `string` | no | Applied to the outer wrapper div. |

`ChatPanel` always uses `credentials: 'include'` — cookie auth Just Works; bearer-auth callers need a custom panel.

## `useChat(args)`

Same arg shape as `<ChatPanel />` minus `className`. Returns:

```ts
{
  messages: ChatUiMessage[];                       // lazy, referentially stable getter per (committedMessages, streamingMessage) pair
  committedMessages: ChatUiMessage[];              // completed history — referentially stable while assistant tokens stream
  streamingMessage: ChatUiMessage | null;          // in-flight assistant message while streaming, null once committed
  status: 'idle' | 'streaming' | 'awaiting_confirmation' | 'cooldown' | 'error';
  notices: ChatUiNotice[];
  pendingConfirmation: ChatUiPendingConfirmation | null;
  lastConfirmResult: ChatUiConfirmResult | null;   // exported from @plumbus/chat-ui; not @plumbus/chat's ChatConfirmResult
  send: (text: string, extras?: { sessionId?: string; locale?: string; extraBody?: Record<string, unknown> }) => Promise<void>;
  confirm: (actionId?: string) => Promise<void>;   // POSTs to confirmUrl (default /chat/{chatName}/confirm)
  decline: (actionId?: string) => Promise<void>;   // POSTs a reject decision
  cancel: () => void;
}
```

- **`committedMessages`, `streamingMessage`, and `messages`**: `useChat` isolates the in-flight assistant reply in `streamingMessage` so `committedMessages` keeps a stable array reference across streaming token updates. `<ChatMessages messages={chat.committedMessages} streamingMessage={chat.streamingMessage} />` renders committed messages inside a memoized `<CommittedMessageList />` sibling separate from the live streaming bubble so every streaming frame reconciles in true O(1) work, with the final bubble committing into the list on `turn.completed`. For consumers that expect a single flat array, `messages` is a lazy compatibility getter cached per `(committedMessages, streamingMessage)` pair via a two-level `WeakMap`: reading an older hook result never evicts the current result's cached array, and when `streamingMessage` is `null` it returns `committedMessages` directly.
- **`send(text, extras?)`**: POSTs a turn. Detects `Content-Type` on the response: `application/json` payloads are unmarshalled as `{ events: ChatEvent[] }`; anything else is read via `readChatStream` with frame-batched SSE updates (`requestAnimationFrame` raced against a fallback timer so backgrounded/hidden tabs never stall) and immediate flushes on terminal events (`turn.completed`, `turn.failed`, `confirmation_required`, `confirmation.resolved`). Calling `send()` while an earlier turn is still streaming flushes and preserves any already-received partial text before aborting the superseded stream, and synchronously updates local history so same-tick back-to-back `send()` or `cancel(); send()` calls always include the prior messages in `clientHistory`. The `extras.extraBody` map is merged into the POST body *before* reserved request fields (`sessionId`, `userMessage`, `audience`, `locale`, `clientHistory`), so `extraBody` cannot overwrite protocol fields, and `clientHistory` is omitted when `persistence !== 'client'`. Use `extraBody` to forward app-specific fields when `beforeTurn` on `registerChatRoutes` reads them.
- **Truncated or interrupted SSE streams**: If an SSE stream reaches EOF without emitting a terminal event (`turn.completed`, `turn.failed`, `confirmation_required`, or `confirmation.resolved`), or rejects with a network error or unexpected `AbortError` when cancellation was not intentional, `useChat` preserves any already-received partial assistant text into `committedMessages` and transitions `status` to `'error'` instead of silently going `'idle'` or staying stuck in `'streaming'`.
- **`confirm(actionId?)` / `decline(actionId?)`**: Perform the real confirmation round-trip by POSTing to `confirmUrl` (default `/chat/{chatName}/confirm`), which the server authenticates like `/turn`, executes the confirmed capability/flow through the framework pipeline, and resumes the turn. The terminal outcome lands in `lastConfirmResult` and a `confirmation.resolved` event. Cookie-authenticated apps must be served from the configured `externalBaseUrl` origin (exact-Origin + CSRF are enforced server-side). Server-side `/confirm` POSTs are never aborted by `cancel()`, unmount, or session switching, and confirmation results use their own generation counter so calling `cancel()` or `send()` within the same session never drops an in-flight confirmation's resolution (only a session switch, unmount, or newer `confirm()`/`decline()` invalidates it).
- **Overlapping sends and confirmations** — A `/confirm` reply starts a separate assistant message after the proposal, even if a later `send()` starts before the reply arrives. An action already pending when a send starts does not override that send's `'idle'` or `'error'` result. A new unanswered action, such as a nested approval from `/confirm`, takes precedence and sets `'awaiting_confirmation'` when the send settles, even if the action arrives between the terminal SSE event and EOF.
- **`cancel()`**: Flushes any already-received streaming deltas, aborts any in-flight `/turn` request/stream (leaving `/confirm` requests unaffected), commits preserved partial text into `committedMessages`, and resets `status` to `'idle'` without server interaction.
- **Session switching & lazy session creation**: Changing the `sessionId` prop to a different session resets all session-scoped state (`committedMessages`, `streamingMessage`, `notices`, `pendingConfirmation`, `lastConfirmResult`, `status: 'idle'`) synchronously on the very first render (never exposing the prior session's text for even one frame), aborts any active turn stream, and invalidates older turn/confirmation generations so messages, confirmations, and `clientHistory` never leak across sessions. Calling `send(text, { sessionId: otherId })` when state belongs to a different session likewise resets session-scoped state and generations before snapshotting `clientHistory`. If you create sessions lazily from an uninitialized session by calling `send(text, { sessionId: newId })` and then updating the `sessionId` prop to `newId`, `useChat` recognizes the matching effective session and preserves the active request and conversation state without aborting or resetting.

### Request failures

Handle promise rejections from `send`, `confirm` and `decline` in custom UIs. Network errors, malformed CSRF cookies and response parsing errors reject the active request and set `status` to `'error'`. HTTP error responses and JSON or SSE responses missing a terminal event set the error status without rejecting. `ChatPanel` catches rejections, displays an alert and re-enables the input.

A cancelled or superseded request's late transport failure does not replace the newer status. The hook still accepts a server confirmation result for the same session after `cancel()` or another `send()`. If a confirmation request fails, the server may already have executed the action. Check its status before retrying.

## Persistence pairing

`persistence` is a server-defined policy ([defining-chats.md](../chat/defining-chats.md#persistence-mode-decision-0009)); the UI side has to be told to match. Mismatching values is the most common configuration footgun.

| Server (`defineChat`) | Client (`<ChatPanel persistence=… />` / `useChat`) | Wire effect | When to use |
|---|---|---|---|
| `persistence: { messageContent: 'server' }` (default) | `persistence="server"` (default) | `clientHistory` omitted; server reads turns from DB. | Audit trail, cross-device continuity. |
| `persistence: { messageContent: 'client' }` | `persistence="client"` | Up to 20 prior messages sent as `clientHistory` on every turn. | Privacy-sensitive chats — message prose never lands in your DB. |
| `persistence: { messageContent: 'client', saveToDb: false }` | `persistence="client"` | Same as above. Server keeps no `chat_session` row at all; cooldowns / per-session limits are enforced from `clientHistory`. | In-product help widgets where DB durability is overkill. |
| `persistence: { messageContent: 'server', saveToDb: false }` | — | **Invalid** — rejected at `defineChat` time. | — |

For client persistence, pass the conversation **before** the new message as `currentMessages` to `buildTurnRequestBody`. The first turn sends `clientHistory: []`. The server appends `userMessage` once and counts it toward the session cap. The hook keeps prior assistant refusal reasons even when the next `send()` runs before React renders the previous response. With `saveToDb: false`, only the supplied history window contributes to prior message counts and refusal cooldowns.

If the client persistence value doesn't match the server's `messageContent`, the chat will still run but behave badly: `'server'` client on a `'client'` chat sends no history (model loses context); `'client'` client on a `'server'` chat ships history the server ignores (wasted bytes).

Apps that opt into `saveToDb: false` cannot use action confirmation — there's no `chat_pending_action` row to hold state across the propose/confirm round-trip. `defineChat` rejects this combination at startup.

The `ChatEvent` types come from `@plumbus/chat` and are reused as-is — no separate UI event vocabulary.

## Headless usage

If you want the state machine without `<ChatPanel />`'s markup, drop `useChat` into your own component. If you want zero React, compose `readChatStream` with the pure helpers:

```ts
import { readChatStream } from '@plumbus/chat-ui';
import { applyChatEvent, initialChatUiState, buildTurnRequestBody } from '@plumbus/chat-ui';

let state = initialChatUiState;
const res = await fetch('/chat/help/turn', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  credentials: 'include',
  body: JSON.stringify(buildTurnRequestBody({ /* … */ })),
});
for await (const evt of readChatStream(res)) {
  state = applyChatEvent(state, evt);
}
```

The pure helpers are the same ones `useChat` uses internally — test them directly with Vitest (see [chat/testing.md](../chat/testing.md)).

## What's not here

- **Bespoke confirmation UX.** `confirm()` / `decline()` perform the server round-trip, but the built-in `<ConfirmationDialog />` is intentionally minimal — build your own dialog on `pendingConfirmation` + `confirm` / `decline` for richer flows.
- **Multi-session management.** `useChatSession` is a placeholder; build your own list/picker on top of `useChat` if you need it.
- **Bearer-token transport.** `useChat` and `<ChatPanel />` always send `credentials: 'include'`. For bearer-auth flows, copy the hook and swap the `fetch` call.
- **A non-React client.** `readChatStream` is framework-agnostic; the rest of the package is React-only.

## File map

| Concern | File |
|---|---|
| `useChat` hook | [`packages/chat-ui/src/hooks/useChat.ts`](../../packages/chat-ui/src/hooks/useChat.ts) |
| Pure helpers | [`packages/chat-ui/src/hooks/useChat-helpers.ts`](../../packages/chat-ui/src/hooks/useChat-helpers.ts) |
| Placeholder session hook | [`packages/chat-ui/src/hooks/useChatSession.ts`](../../packages/chat-ui/src/hooks/useChatSession.ts) |
| SSE parser | [`packages/chat-ui/src/client/event-stream.ts`](../../packages/chat-ui/src/client/event-stream.ts) |
| `<ChatPanel />` and sub-components | [`packages/chat-ui/src/components/`](../../packages/chat-ui/src/components/) |
