# Changelog

## Unreleased

- Client-managed history includes only prior messages. Pass the conversation before the new message to `buildTurnRequestBody`. The server appends the current message once.

## 0.3.2 — 2026-12-30

### Added

- **O(1) streaming render isolation (`committedMessages`, `streamingMessage`)**: `useChat` now exposes `committedMessages` and `streamingMessage` alongside the backwards-compatible `messages` getter so committed history retains referential identity across streaming token updates. `<ChatPanel />` passes both to `<ChatMessages />`, which renders committed messages inside a memoized sibling `CommittedMessageList` separate from the live streaming bubble for true O(1) streaming reconciliation, with the final bubble committing into the list on `turn.completed`.
- **`applyChatEvents` batch reducer**: Exported a single-pass batch reducer `(state, readonly ChatEvent[]) → state` that coalesces consecutive `message.delta` tokens and clones message/notice arrays at most once per batch.

### Fixed

- **Frame-batched SSE with hidden-tab fallback**: Batches SSE streaming updates via `requestAnimationFrame` raced against a cancellable fallback timer (with immediate 16 ms fallback when already hidden) so backgrounding a tab mid-frame never stalls streaming, while terminal events (`turn.completed`, `turn.failed`, `confirmation_required`, `confirmation.resolved`) flush immediately.
- **Pair-scoped `messages` compatibility getter**: Scoped the lazy `messages` array cache to each `(committedMessages, streamingMessage)` pair via a two-level `WeakMap` so reading an older hook snapshot never evicts the current snapshot's cached array.
- **Session switching & lazy session creation**: Switching `sessionId` to a different session now resets all session-scoped state (`committedMessages`, `streamingMessage`, `notices`, `pendingConfirmation`, `lastConfirmResult`, `status: 'idle'`), invalidates outstanding turn/confirm generations, and aborts active turn streams (without aborting server-side `/confirm` POSTs) so data and `clientHistory` never leak across sessions. Calling `send(text, { sessionId })` before updating the `sessionId` prop to match preserves the in-flight request and state.
- **Partial text preservation & synchronous `clientHistory`**: `cancel()` and superseding `send()` calls flush already-received deltas before aborting, preserving partial assistant text; synchronous state mirroring ensures same-tick `cancel(); send()` and back-to-back `send()` calls always include prior messages and preserved partial text in `clientHistory`.
- **Confirmation / turn race isolation**: Monotonic request and session generation counters prevent a superseded turn's EOF from clobbering an active `pendingConfirmation` or `confirm()` stream, and prevent late confirmation responses from a previous session from mutating the new session. When a newer `send()` supersedes an in-flight `/confirm` stream, confirm deltas are buffered separately so replies are never merged into the newer turn's `streamingMessage` and neither confirm replies nor nested `confirmation_required` actions are lost if the follow-up `send()` fails (e.g. HTTP 409 `chat.session_busy`).
- **`extraBody.sessionId` selects the turn's session**: a session named in `extras.extraBody` works like `extras.sessionId`, so the turn carries only that session's history. Other fields in `extraBody` still override the turn's own.
- **Truncated SSE streams & unexpected `AbortError`**: Streams ending without a terminal event (`turn.completed`, `turn.failed`, `confirmation_required`, `confirmation.resolved`) or rejecting with an unexpected `AbortError` when cancellation was not intentional now preserve partial text and transition `status` to `'error'`.

## 0.3.1 — 2026-12-11

Streaming, React render, and memory improvements. No peer range changes.

### Fixed

- **Stream teardown & microtask batching.** Added SSE reader cancellation on abort/unmount (with `useChat().cancel()` aborting in-flight `send()` requests while leaving `/confirm` requests unaffected), 1 MiB SSE line buffer cap, microtask event batching, `MAX_CHAT_NOTICES = 50` cap, and `React.memo` around message rows.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/chat` `0.3.x`, `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- Join the coordinated core 0.7.x release family with updated Plumbus peer dependencies. This is a new minor line so legacy caret updates cannot silently select it. Runtime APIs in this package are unchanged.
- Update all installed Plumbus packages together; packages publish to npm’s default `latest` dist-tag. Read the [security release migration checklist](../../docs/upgrading-security-release.md) and run `plumbus init --patch` for agent wiring v16.

## 0.1.7 — 2026-07-26 — confirm round-trip + tool-calling events

### Changed

- **`useChat.confirm()` performs the real confirmation round-trip.** It now POSTs to `confirmUrl` (default `/chat/{chatName}/confirm`) instead of only clearing local state. Added `decline(actionId)` and `lastConfirmResult` (a `ChatUiConfirmResult`). Cookie-authenticated apps must be served from the server's configured origin (exact-Origin + CSRF enforced server-side).
- **`applyChatEvent` reducer** handles the new `tool.started` / `tool.completed` / `tool.failed` / `confirmation.resolved` events and the additive `inputSchemaHash` / `projection` fields on `confirmation_required`.
- **`<ConfirmationDialog />` is wired through `<ChatPanel />`** to `confirm` / `decline`.

### Requires

- **`@plumbus/chat` ≥ 0.1.11** with Path B provider-native tool calling and the `POST /chat/:name/confirm` route (see its changelog). Declared peer stays `0.1.x`.
- **`@plumbus/core` ≥ 0.6.11** in practice (via chat 0.1.11). Declared peer stays `0.5.x || 0.6.x`.
- **A `@plumbus/chat` that ships the `./protocol` export subpath.** `useChat` imports `CHAT_CSRF_COOKIE_NAME` / `CHAT_CSRF_HEADER_NAME` from `@plumbus/chat/protocol` rather than the package root, so the browser bundle does not pull in `node:crypto` and the `@plumbus/core` CLI — a graph strict bundlers such as Turbopack refuse to resolve for a client component. Against an older `@plumbus/chat` without that subpath, module resolution fails at build time.

## 0.1.6

### Changed

- Peer dependency `@plumbus/core` corrected to `0.5.x || 0.6.x` so npm accepts `@plumbus/core` **0.6.x** (`^0.5.0 <0.7.0` only matched 0.5.x under npm semver).

## 0.1.5

### Changed

- Peer dependency `@plumbus/core` widened to `^0.5.0 <0.7.0` for `@plumbus/core` **0.6.x** compatibility.

## 0.1.4

### Changed

- Peer dependency `@plumbus/core` updated to `^0.5.0 <0.6.0` for the **0.5.0** release.

## 0.1.3

### Documentation

- README ecosystem table lists `@plumbus/api` (partner external API add-on).

## 0.1.2 — 2026-05-25

- `buildTurnRequestBody` now propagates each message's `refusalReason` into the `clientHistory` wire payload. Required for `@plumbus/chat@0.1.2`'s `saveToDb: false` mode — server-side behavioral cooldown enforcement uses the per-message refusal flags from the wire when there's no DB state.
- Exported `WireHistoryMessage` + `WireRefusalReason` types alongside existing helper types.

## 0.1.1 — 2026-05-19

- Auto-detect JSON vs SSE responses in `useChat` (`credentials: 'include'` for cookie auth).
- `send(text, extras?)` supports per-call `sessionId`, `locale`, and `extraBody` overrides.
- `turn.completed` applies `inScope` / `refusalReason` to the last assistant message.
- Exported `applyChatEvent`, `buildTurnRequestBody`, and related helper types from the package barrel.

## 0.1.0 — 2026-05-19

Initial release. Thin React layer over `@plumbus/chat`'s event stream.

### Added

- `useChat({ chatName, sessionId, audience, locale, persistence?, turnUrl? })`
  hook that subscribes to the chat SSE event stream and reduces it into local
  state (messages, status, notices, pendingConfirmation). In `client`
  persistence mode `send()` sends the last 20 local messages as
  `clientHistory` on the wire (Task 7.4b).
- `applyChatEvent` and `buildTurnRequestBody` exported as pure helpers so the
  state-transition logic is independently testable.
- `readChatStream(response)` async-iterator that parses `data: …\n\n` SSE
  frames into typed `ChatEvent`s.
- `<ChatPanel>`, `<ChatMessages>`, `<ChatInput>`, `<ConfirmationDialog>`,
  `<SourceCitation>` components — minimal Tailwind-passthrough, no design
  system.
