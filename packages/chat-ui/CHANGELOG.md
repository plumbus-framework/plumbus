# Changelog


## 0.4.0-beta.3 — 2026-12-30 — steadier streaming

Peer ranges unchanged. No migration.

- **`useChat` adds `committedMessages` and `streamingMessage`** next to `messages`, so finished messages do not render again for every streamed token. `<ChatMessages />` takes `streamingMessage`. `applyChatEvents` applies many events at once, `message.replaced` and `clientActions` included.
- **Fixed:** partial text is kept after `cancel()`, a new `send()` or a broken stream; a stream that ends without a final event sets `status: 'error'`; a late reply never changes another session; background tabs keep streaming.

## 0.4.0-beta.2 — 2026-12-14 — main 0.3.1 merge

Peer ranges unchanged. No migration.

- **From main (0.3.1):** picks up `useChat` and SSE event-stream cleanup/memory fixes merged from `main`.
## 0.4.0-beta.1 — 2026-11-12 — replaced replies and client actions

- `applyChatEvent` handles **`message.replaced`**: the in-progress assistant message's content becomes the replacement text and `replacedCode` records the code (server-side `validateReply` or a guard rewrite in `@plumbus/chat` 0.4.0-beta.4).
- `turn.completed.clientActions` lands on the assistant message as `ChatUiMessage.clientActions` for the page to carry out.
- Additive; with older chat servers neither event field appears and nothing changes. Peers unchanged.

## 0.4.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.4.0-beta.0 follows 0.3.0-beta.0 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.3.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/chat` `>=0.4.0-beta.0 <0.5.0`, `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; they stay prerelease-inclusive until the family goes stable.

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.3.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.3.1 — 2026-12-11

Streaming, React render, and memory improvements. No peer range changes.

### Fixed

- **Stream teardown & microtask batching.** Added SSE reader cancellation on abort/unmount (with `useChat().cancel()` aborting in-flight `send()` requests while leaving `/confirm` requests unaffected), 1 MiB SSE line buffer cap, microtask event batching, `MAX_CHAT_NOTICES = 50` cap, and `React.memo` around message rows.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/chat` `0.3.x`, `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.3.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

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
