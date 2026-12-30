# Changelog

## 0.3.3 — 2026-12-30

### Fixed

- Declares `usageIsCumulative`, so `@plumbus/voice` charges each turn only its own usage.
- Track all overlapping synthesis streams in a `Set` so `abortAll()` and `flush()` retire all active streams cleanly (including any waiting on a pending connect or reconnect, without opening a replacement socket after teardown), shared-client disconnects allow pre-audio streams to retry on a fresh client while retiring mid-stream siblings cleanly (waking sibling generators instead of hanging), cancelled queues are always discarded even after generation settles (without closing a reusable socket on `abortAll()`), and retired entries are removed without leaks.

### Performance

- Drain `DeepdubTTSProvider.synthesizeStream()` queues with a head index and periodic compaction instead of `Array.prototype.shift()`, avoiding `O(n^2)` overhead on large chunk bursts.

## 0.3.2 — 2026-12-11

Connection lifecycle and stream teardown fixes. No peer range changes.

### Fixed

- **Connect generation guards** to close superseded sockets during connect/close races and cancel unread HTTP response streams on abort.

## 0.3.1 — 2026-11-02

- A cancelled reply (barge-in or `abortAll`) now drops its queued audio, ignores chunks that arrive late (they are still counted for billing) and closes its socket; the next reply opens a new one.
- Use the core error subpath to avoid loading CLI/governance tooling for provider errors. See [worker footprint](../../docs/voice/worker-footprint.md).

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`, `@plumbus/voice` `0.6.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.2 — 2026-09-23

- Advance the recommended/default TTS model to `dd-etts-3.3` after live Hebrew synthesis verification; retain explicit `dd-etts-3.2` / `dd-etts-3.0` options and existing contract pricing. Pin a model explicitly when its output must remain unchanged across upgrades.

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- Join the coordinated core 0.7.x release family with updated Plumbus peer dependencies. This is a new minor line so legacy caret updates cannot silently select it. Runtime APIs in this package are unchanged.
- Update all installed Plumbus packages together; packages publish to npm’s default `latest` dist-tag. Read the [security release migration checklist](../../docs/upgrading-security-release.md) and run `plumbus init --patch` for agent wiring v16.

## 0.1.4

### Changed

- **Usage is metered in seconds of generated audio, not characters of input text** — Deepdub bills by minutes of generated audio (vendor's conversion: ~1,000 characters ≈ 1 minute), so the provider now accumulates output PCM bytes and reports `seconds` (PCM16 mono at the stream's configured rate, default 48 kHz). The ledger pricing entry's unit is now `audioOutputSeconds`.
- **The rate is env-driven: `DEEPDUB_USD_PER_MINUTE`.** Deepdub pricing is contract-based with no public rate card, so deployments set their real contract rate. Default `0.143` (the effective rate of the smallest published AI-agents tier: $300/mo for 2.1M credits ≈ 2,100 minutes). Resolved per lookup, so the env var applies regardless of import order; invalid values fall back to the default with a warning.

## 0.1.3

### Added

- **The disconnect error is now catchable at all.** `generateToBuffer` → `generateTo` are plain (non-async) functions in `@deepdub/node`, and the socket readyState check throws *synchronously*. `#startGeneration(...).catch(reconnect)` therefore never attached its handler — the throw escaped `synthesizeStream` and no reconnect ever ran, in this version or the previous single-retry one. `#startGeneration` is now `async`, which turns that throw into a rejection the retry path can see. Guarded by a wire test whose fake throws synchronously, as the SDK does; every earlier fake used `async generateToBuffer`, which returns a rejection, so the retry looked healthy while production died.
- **Idle sockets are replaced, not trusted.** `wss://wsapi.deepdub.ai/open` is closed by the far end after an idle gap and the SDK has no keepalive for it (`asyncStreamPing` exists only for the separate `wss://wss.deepdub.ai/ws` streaming endpoint, and API Gateway ignores websocket ping frames regardless). A socket unused for longer than 120 s is now discarded and reopened before synthesis, so a conversational pause costs a handshake instead of a failed turn. Overridable for tests via the credentials option `idleReconnectMs`.
- **Websocket reconnect with backoff** — a dropped or refused Deepdub websocket is now retried up to 3 times, 1 s apart, for both the initial connect and a mid-turn drop (previously: one immediate retry after a drop, none for a refused connect). Deepdub closes an idle socket, so a long conversational pause left the next reply failing with `WebSocket is not connected. Call connect() first.` and the voice session effectively dead. Retries stop early when the turn is aborted, and are skipped once any audio has been published (re-synthesizing would replay the opening of the reply). Spacing is overridable for tests via the provider credentials option `reconnectDelayMs`.

### Fixed

- **`mapDeliveryTone` no longer drops a tone-supplied `voiceId`** — a per-turn `DeliveryTone.voiceId` (e.g. an emotional style variant `voicePromptId` of the same speaker family, chosen by a tone classifier) now overrides the static `tts.voiceId` on every synthesis call, enabling per-register style switching. Requires `@plumbus/voice` ≥ 0.4.4 for the `DeliveryTone.voiceId` field. Falls back to the static voice when absent.

## 0.1.2

### Added

- Persisted voice cloning on `DEEPDUB_TTS_REGISTRATION.clone` (`addVoice` create, REST get/delete, SDK `listVoices`).
- Instant-reference preview via `synthesizeWithVoiceReference` / HTTP `generateToBuffer` + `voiceReference`.
- Session TTS with `tts.options.voiceReference` wraps the HTTP buffer as a single-chunk async iterable (non-streaming preview).

### Changed

- Dependency `@deepdub/node` bumped to `^3.0.2`.

## 0.1.1

### Fixed

- Attach `DEEPDUB_VOICE_PRICING` on `DEEPDUB_TTS_REGISTRATION.pricing` so `createProviderRegistry()` seeds ledger USD for `deepdub-phantom-x`.

## 0.1.0

### Added

- Initial extraction of the Deepdub TTS provider from `@plumbus/voice` 0.3.0.
- Export: `DEEPDUB_TTS_REGISTRATION` (register via `*_REGISTRATION` passed to `createProviderRegistry()`).
- Required env / credentials: `DEEPDUB_API_KEY` (`apiKey`); optional `DEEPDUB_VOICE_ID` for harnesses and smoke tests.
